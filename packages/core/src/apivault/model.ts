import * as z from 'zod/v4';
import { TOOL_NAME } from '../catalog/catalog-model.js';
import type { ToolRisk } from '../policy/risk.js';
import { isCredentialName, LITERAL_SECRET_HINT, looksLikeCredential } from './literal-secrets.js';
import { type PaginationSpec, parsePaginationSpec } from './pagination.js';
import {
  checkVariablesSchema,
  classifyGraphql,
  GRAPHQL_LIMITS,
  GraphqlError,
  type GraphqlSpec,
  parseGraphqlDocument,
  variablesSchema,
} from './protocols/graphql.js';

/**
 * REST operations and environments of a `rest` connection (ADR 0033): the stored definitions the
 * gateway builds catalog tools from and sends one HTTP request per call with. Everything here is
 * owner input, validated before it is stored and again (by the request builder) before it is sent.
 * Messages name fields, never submitted values.
 */

/** Methods a REST operation may use. `OPTIONS`, `TRACE` and `CONNECT` are never sent. */
export const HTTP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

/** Where a parameter travels; the request body is declared apart (`body`). */
export const PARAMETER_LOCATIONS = ['path', 'query', 'header'] as const;
export type ParameterLocation = (typeof PARAMETER_LOCATIONS)[number];

/** The risk an owner declares. `unknown` (the default) is treated like a write by policy. */
export const DECLARED_RISKS = ['read', 'write', 'destructive', 'unknown'] as const satisfies readonly ToolRisk[];

export const API_VAULT_LIMITS = {
  /** Operations per connection: the most tools one MCP upstream may list, too. */
  maxOperationsPerConnection: 1000,
  /** Operations one create request may carry. */
  maxOperationsPerRequest: 50,
  maxEnvironmentsPerConnection: 10,
  maxParameters: 64,
  maxTags: 16,
  maxVariables: 32,
  maxPathChars: 1024,
  maxBaseUrlChars: 2048,
  maxVariableChars: 256,
  /** Fixed headers and fixed query parameters one operation may declare (each). */
  maxFixedValues: 16,
  /** One fixed header or query value template. */
  maxFixedValueChars: 1024,
  /** One parameter or body schema, serialized. */
  maxSchemaBytes: 16 * 1024,
  /** One whole operation definition, serialized. */
  maxDefinitionBytes: 32 * 1024,
  /** Most bytes of a JSON request body the gateway sends. */
  maxRequestBodyBytes: 256 * 1024,
  /** Default and longest wait for the upstream's answer. */
  defaultTimeoutMs: 30_000,
  minTimeoutMs: 1_000,
} as const;

/** Operation (tool) names: lower case, so two operations never differ by case alone. */
export const OPERATION_NAME = /^[a-z][a-z0-9_]{0,63}$/;
/** Parameter names, used as argument property names and as query or header names. */
const PARAMETER_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
/** RFC 9110 `token`, for a header parameter's name. */
const HEADER_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const TAG = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
export const ENVIRONMENT_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
/**
 * A `{{name}}` reference to a variable of the environment a call is sent in: usable in the path
 * template and in fixed header and query values. It only ever fills a value; the origin and base
 * path come from the environment's base URL alone.
 */
const VARIABLE_REF = /\{\{([^{}]*)\}\}/g;
/**
 * The environment's call policy as the environment routes take it (`invoke`): `inherit` adds
 * nothing, `approve` makes every call in it wait for a person, `deny` refuses every call in it
 * before anything is sent. Since ADR 0036 it is stored as the environment's `environment`-level
 * policy row (Ask or Deny; `inherit` removes it), so it and the policy API agree.
 */
export const ENVIRONMENT_INVOKE = ['inherit', 'approve', 'deny'] as const;
export type EnvironmentInvoke = (typeof ENVIRONMENT_INVOKE)[number];
/**
 * The environment's call policy as read back: {@link EnvironmentInvoke}, or `allow` when its
 * `environment` rules say Auto (set through the policy API).
 */
export type EnvironmentMode = EnvironmentInvoke | 'allow';
/**
 * Path template characters: RFC 3986 `pchar` without `%` (an owner cannot pre-encode a slash or a
 * dot segment) plus `/` and the `{name}` placeholder braces.
 */
const PATH_TEMPLATE = /^\/[A-Za-z0-9\-._~!$&'()*+,;=:@/{}]*$/;
const PLACEHOLDER = /\{([^{}]*)\}/g;

/**
 * Header names an argument can never set: what the transport or the gateway owns (framing, host,
 * hop-by-hop), ambient or forwarded credentials and identity, and the gateway's own trace context.
 * The credential's own header names are refused on top, at build time.
 */
const RESERVED_HEADERS = new Set([
  'host',
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'content-length',
  'content-type',
  'content-encoding',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'te',
  'trailer',
  'upgrade',
  'expect',
  'origin',
  'referer',
  'forwarded',
  'via',
  'x-real-ip',
  'x-api-key',
  'traceparent',
  'tracestate',
  'baggage',
  'accept-encoding',
]);
const RESERVED_HEADER_PREFIXES = ['proxy-', 'x-forwarded-', 'sec-', 'cf-', 'mcp-'];

/** Whether an argument may set the header `name` (case-insensitive). */
export function isReservedHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return RESERVED_HEADERS.has(lower) || RESERVED_HEADER_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

const JsonObject = z.record(z.string(), z.unknown());

export const ParameterInput = z
  .object({
    name: z.string().max(64),
    in: z.enum(PARAMETER_LOCATIONS),
    required: z.boolean().optional(),
    description: z.string().max(1000).optional(),
    schema: JsonObject.optional(),
  })
  .strict();

export const OperationInput = z
  .object({
    name: z.string().max(64),
    title: z.string().max(200).optional(),
    description: z.string().max(4000).optional(),
    tags: z.array(z.string().max(32)).max(API_VAULT_LIMITS.maxTags).optional(),
    method: z.enum(HTTP_METHODS),
    path: z.string().max(API_VAULT_LIMITS.maxPathChars),
    parameters: z.array(ParameterInput).max(API_VAULT_LIMITS.maxParameters).optional(),
    body: z
      .object({
        required: z.boolean().optional(),
        description: z.string().max(1000).optional(),
        schema: JsonObject.optional(),
      })
      .strict()
      .optional(),
    risk: z.enum(DECLARED_RISKS).optional(),
    headers: z
      .record(z.string().max(64), z.string().max(API_VAULT_LIMITS.maxFixedValueChars))
      .optional()
      .describe(
        'Fixed request headers; values may reference environment variables as {{name}}. A credential header name or a value that looks like a credential is refused: secrets belong in the environment credential',
      ),
    query: z
      .record(z.string().max(64), z.string().max(API_VAULT_LIMITS.maxFixedValueChars))
      .optional()
      .describe(
        'Fixed query parameters; values may reference environment variables as {{name}}. A credential parameter name or a value that looks like a credential is refused',
      ),
    // Validated by parsePaginationSpec in validateOperation; opaque here so the shape is one place.
    pagination: z.record(z.string(), z.unknown()).optional(),
    response: z
      .object({ description: z.string().max(1000).optional() })
      .strict()
      .optional(),
    timeoutMs: z.number().int().min(API_VAULT_LIMITS.minTimeoutMs).max(API_VAULT_LIMITS.defaultTimeoutMs).optional(),
    graphql: z
      .object({
        document: z.string().max(GRAPHQL_LIMITS.maxDocumentChars),
        operationName: z.string().max(64).optional(),
        persisted: z.boolean().optional(),
        introspection: z.boolean().optional(),
        variables: JsonObject.optional(),
      })
      .strict()
      .optional()
      .describe(
        'A GraphQL operation (API_VAULT_PROTOCOLS graphql, ADR 0044): the gateway sends {query, operationName, variables} from this stored document; a read must hold only queries and a mutation needs write or destructive risk',
      ),
  })
  .strict();
export type OperationInput = z.infer<typeof OperationInput>;

export const EnvironmentInput = z
  .object({
    name: z.string().max(32).optional(),
    baseUrl: z.string().max(API_VAULT_LIMITS.maxBaseUrlChars),
    variables: z.record(z.string().max(64), z.string().max(API_VAULT_LIMITS.maxVariableChars)).optional(),
    credentialQuery: z.string().max(64).nullable().optional(),
  })
  .strict();
export type EnvironmentInput = z.infer<typeof EnvironmentInput>;

export const EnvironmentPatch = z
  .object({
    baseUrl: z.string().max(API_VAULT_LIMITS.maxBaseUrlChars).optional(),
    variables: z.record(z.string().max(64), z.string().max(API_VAULT_LIMITS.maxVariableChars)).optional(),
    credentialQuery: z.string().max(64).nullable().optional(),
    active: z.literal(true).optional(),
    invoke: z.enum(ENVIRONMENT_INVOKE).optional(),
  })
  .strict()
  .refine(
    (body) =>
      body.baseUrl !== undefined ||
      body.variables !== undefined ||
      body.credentialQuery !== undefined ||
      body.active !== undefined ||
      body.invoke !== undefined,
    'nothing to update',
  );

export interface OperationParameter {
  name: string;
  in: ParameterLocation;
  required: boolean;
  description?: string;
  schema: Record<string, unknown>;
}

/** A validated, stored REST operation. */
export interface RestOperation {
  name: string;
  title?: string;
  description?: string;
  tags: string[];
  method: HttpMethod;
  path: string;
  parameters: OperationParameter[];
  /** A JSON request body, taken from the `body` argument. */
  body: { required: boolean; description?: string; schema: Record<string, unknown> } | null;
  risk: ToolRisk;
  /** Fixed headers sent with every call; values may hold `{{variable}}` references. */
  headers: Record<string, string>;
  /** Fixed query parameters sent with every call; values may hold `{{variable}}` references. */
  query: Record<string, string>;
  /** How the API pages its answers, when it does; only a `read` operation may follow pages. */
  pagination?: PaginationSpec;
  response?: { description?: string };
  timeoutMs?: number;
  /** A GraphQL operation (ADR 0044): the body is built from this stored document, never an argument. */
  graphql?: GraphqlSpec;
}

/** A validated, stored environment of one connection. */
export interface RestEnvironment {
  id: string;
  connectionId: string;
  name: string;
  /** Normalized: origin plus an optional path prefix, no trailing slash, query or fragment. */
  baseUrl: string;
  variables: Record<string, string>;
  /**
   * The query parameter the credential's single value is sent in, or null to send the credential's
   * headers as headers. Only an `api_key` credential (exactly one header) can be sent in a query.
   */
  credentialQuery: string | null;
  /**
   * Which sealed secret this environment sends: `connection:<id>`, the connection's own credential,
   * or `environment:<id>`, this environment's own (whose slot may be empty: then nothing is sent).
   */
  secretRef: string;
  /** Whether this environment's own credential slot holds a sealed credential. */
  hasCredential: boolean;
  /**
   * The hosts the key `secretRef` names was entered for (see `key-host.ts`); null when unknown.
   * Absent when it names none that is bound to a host: an empty slot, or a connection without a
   * credential or with an OAuth grant.
   */
  keyOrigins?: string | null;
  /** The environment's call policy (see {@link EnvironmentMode}). */
  invoke: EnvironmentMode;
  active: boolean;
  /**
   * Set when the upstream refused this environment's credential (HTTP 401) on a call while the
   * environment was not the active one; the connection's own status speaks for the active one.
   */
  authStatus?: 'auth_required';
  createdAt: number;
  updatedAt: number;
}

/** A definition refused before anything is stored; `field` is a JSON path, never a value. */
export class DefinitionError extends Error {
  override name = 'DefinitionError';
  constructor(
    readonly code: 'invalid_operation' | 'invalid_environment',
    readonly field: string,
    message: string,
  ) {
    super(message);
  }
}

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

/** Whether `text` holds a control character (C0, DEL or C1). */
export function hasControl(text: string): boolean {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
  return /[\u0000-\u001f\u007f-\u009f]/.test(text);
}

/** The `{name}` placeholders of a path template, in order (`{{variable}}` references excluded). */
export function placeholders(path: string): string[] {
  return [...path.replace(VARIABLE_REF, 'v').matchAll(PLACEHOLDER)].map((match) => match[1] ?? '');
}

/** The `{{name}}` variable references of a template, in order. */
export function variableRefs(template: string): string[] {
  return [...template.matchAll(VARIABLE_REF)].map((match) => match[1] ?? '');
}

/**
 * Fill the `{{name}}` references of a fixed header or query value from `variables`; `missing` is
 * called with the first name the environment lacks (and must throw).
 */
export function fillVariables(
  template: string,
  variables: Readonly<Record<string, string>>,
  missing: (name: string) => never,
): string {
  return template.replace(VARIABLE_REF, (_match, name: string) => {
    const value = Object.hasOwn(variables, name) ? variables[name] : undefined;
    return value === undefined ? missing(name) : value;
  });
}

/** A fixed header value: visible ASCII, space and tab, as any header value the gateway sends. */
const FIXED_HEADER_VALUE = /^[\t\x20-\x7e]*$/;

/**
 * Validate an operation's fixed headers or query parameters: at most {@link API_VAULT_LIMITS}
 * `maxFixedValues`, names that are tokens (a header that is not reserved), values without control
 * characters (a header value visible ASCII), and every `{{reference}}` a well-formed variable name.
 * Header names are kept as given; two names that differ by case alone are refused.
 */
function fixedValues(
  raw: Record<string, string> | undefined,
  kind: 'header' | 'query',
  field: string,
  fail: (field: string, message: string) => never,
): Record<string, string> {
  const entries = Object.entries(raw ?? {});
  if (entries.length > API_VAULT_LIMITS.maxFixedValues)
    fail(field, `${field} holds more than ${API_VAULT_LIMITS.maxFixedValues}`);
  const out: Record<string, string> = {};
  const lower = new Set<string>();
  for (const [name, value] of entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (kind === 'header') {
      if (!HEADER_TOKEN.test(name) || name.length > 64 || isReservedHeader(name)) {
        fail(field, `${field} names a header an operation may not set`);
      }
      if (lower.has(name.toLowerCase())) fail(field, `${field} names a header twice`);
      lower.add(name.toLowerCase());
      if (!FIXED_HEADER_VALUE.test(value)) fail(`${field}.${name}`, `${field}.${name} holds a control character`);
    } else {
      if (!PARAMETER_NAME.test(name)) fail(field, `${field} has a name not matching ${PARAMETER_NAME.source}`);
      if (hasControl(value)) fail(`${field}.${name}`, `${field}.${name} holds a control character`);
    }
    // Fixed values are stored and shown in clear and never scrubbed from answers: no secret here.
    if (isCredentialName(name)) fail(field, `${field} names a credential; ${LITERAL_SECRET_HINT}`);
    if (looksLikeCredential(value)) {
      fail(`${field}.${name}`, `${field}.${name} holds what looks like a credential; ${LITERAL_SECRET_HINT}`);
    }
    const stray = value.replace(VARIABLE_REF, '');
    for (const ref of variableRefs(value)) {
      if (!VARIABLE_NAME.test(ref)) fail(`${field}.${name}`, `${field}.${name} has a malformed {{variable}} reference`);
    }
    if (stray.includes('{{') || stray.includes('}}')) {
      fail(`${field}.${name}`, `${field}.${name} has an unbalanced {{variable}} reference`);
    }
    out[name] = value;
  }
  return out;
}

const SCALAR_TYPES = new Set(['string', 'integer', 'number', 'boolean']);

/** The JSON Schema `type` values a schema allows, or null when it does not say. */
function schemaTypes(schema: Record<string, unknown>): string[] | null {
  const type = schema.type;
  if (typeof type === 'string') return [type];
  if (Array.isArray(type) && type.every((entry) => typeof entry === 'string')) return type as string[];
  return null;
}

function checkParameterSchema(parameter: OperationParameter, field: string): void {
  const fail = (message: string) => {
    throw new DefinitionError('invalid_operation', field, message);
  };
  if (bytes(parameter.schema) > API_VAULT_LIMITS.maxSchemaBytes) {
    fail(`${field} exceeds ${API_VAULT_LIMITS.maxSchemaBytes} bytes`);
  }
  const types = schemaTypes(parameter.schema);
  // A path or header value is one scalar; a query value is a scalar or a list of scalars, sent as
  // repeated parameters. Anything else could not be put on the wire without guessing an encoding.
  if (!types || types.length === 0) fail(`${field}.type must name scalar types`);
  for (const type of types ?? []) {
    if (SCALAR_TYPES.has(type)) continue;
    if (type === 'array' && parameter.in === 'query') {
      const items = parameter.schema.items;
      const itemTypes = items && typeof items === 'object' ? schemaTypes(items as Record<string, unknown>) : null;
      if (itemTypes && itemTypes.length > 0 && itemTypes.every((entry) => SCALAR_TYPES.has(entry))) continue;
      fail(`${field}.items.type must name scalar types`);
    }
    fail(
      `${field}.type allows only string, integer, number or boolean${parameter.in === 'query' ? ' (or an array of them)' : ''}`,
    );
  }
}

/**
 * Validate one operation into its stored form. Checks, besides the field shapes: the name, the
 * path template (starts with `/`, only `pchar`, no `%`, no empty, `.` or `..` segment, every
 * placeholder a whole well-formed name), that every path placeholder is a declared path parameter
 * or an environment variable (resolved at build time) and every path parameter appears, unique
 * parameter names (header names case-insensitively, and never `body` while a body is declared),
 * scalar parameter schemas, header names that are tokens and not reserved, no body on `GET` or
 * `HEAD`, a `read` risk only on `GET` or `HEAD`, and the size caps.
 */
export function validateOperation(input: OperationInput, at = 'operation'): RestOperation {
  const fail = (field: string, message: string): never => {
    throw new DefinitionError('invalid_operation', field, message);
  };
  if (!OPERATION_NAME.test(input.name) || !TOOL_NAME.test(input.name)) {
    fail(`${at}.name`, `${at}.name must match ${OPERATION_NAME.source}`);
  }
  const path = input.path;
  if (!PATH_TEMPLATE.test(path)) fail(`${at}.path`, `${at}.path must start with / and use only URL path characters`);
  if (hasControl(path)) fail(`${at}.path`, `${at}.path holds a control character`);
  const segments = path.slice(1).split('/');
  // A trailing slash is the one empty segment allowed: `/users/` is a distinct resource.
  segments.forEach((segment, index) => {
    if (segment === '' && index !== segments.length - 1) fail(`${at}.path`, `${at}.path has an empty segment`);
    if (segment === '.' || segment === '..') fail(`${at}.path`, `${at}.path has a dot segment`);
  });
  // `{{variable}}` references first: what is left may hold only `{param}` placeholders.
  for (const name of variableRefs(path)) {
    if (!VARIABLE_NAME.test(name)) fail(`${at}.path`, `${at}.path has a malformed {{variable}} reference`);
  }
  const unreferenced = path.replace(VARIABLE_REF, 'v');
  const stripped = unreferenced.replace(PLACEHOLDER, '');
  if (stripped.includes('{') || stripped.includes('}')) fail(`${at}.path`, `${at}.path has an unbalanced brace`);
  const names = placeholders(path);
  for (const name of names) {
    if (!PARAMETER_NAME.test(name)) fail(`${at}.path`, `${at}.path has a malformed placeholder`);
  }
  if (new Set(names).size !== names.length) fail(`${at}.path`, `${at}.path names a placeholder twice`);

  const body = input.body
    ? {
        required: input.body.required ?? false,
        ...(input.body.description !== undefined ? { description: input.body.description } : {}),
        schema: input.body.schema ?? { type: 'object' },
      }
    : null;
  const graphql = input.graphql ? validateGraphql(input, at, fail) : undefined;
  if (body && (input.method === 'GET' || input.method === 'HEAD')) {
    fail(`${at}.body`, `${at}.body is not allowed on ${input.method}`);
  }
  // A declared read gets read treatment (response cache eligibility, read policy defaults, page
  // following), so only a method that is safe by definition may claim it.
  // A GraphQL read is a POST whose stored document was checked to hold only queries.
  if (input.risk === 'read' && input.method !== 'GET' && input.method !== 'HEAD' && !graphql) {
    fail(`${at}.risk`, `${at}.risk "read" is allowed only on GET and HEAD; declare write, destructive or unknown`);
  }
  if (body && bytes(body.schema) > API_VAULT_LIMITS.maxSchemaBytes) {
    fail(`${at}.body.schema`, `${at}.body.schema exceeds ${API_VAULT_LIMITS.maxSchemaBytes} bytes`);
  }

  const seen = new Set<string>();
  const parameters: OperationParameter[] = (input.parameters ?? []).map((raw, index) => {
    const field = `${at}.parameters.${index}`;
    if (!PARAMETER_NAME.test(raw.name)) fail(`${field}.name`, `${field}.name must match ${PARAMETER_NAME.source}`);
    const key = raw.in === 'header' ? raw.name.toLowerCase() : raw.name;
    if (seen.has(key) || seen.has(raw.name.toLowerCase())) fail(`${field}.name`, `${field}.name is declared twice`);
    seen.add(key);
    seen.add(raw.name.toLowerCase());
    if (body && raw.name === 'body') fail(`${field}.name`, `${field}.name "body" is the request body's argument`);
    if (graphql && raw.name === 'variables') {
      fail(`${field}.name`, `${field}.name "variables" is the GraphQL variables argument`);
    }
    if (graphql && raw.in === 'query' && isGraphqlRequestParameter(raw.name)) {
      fail(`${field}.name`, `${field}.name "${raw.name}" would carry a GraphQL request outside the stored document`);
    }
    if (raw.in === 'header' && (!HEADER_TOKEN.test(raw.name) || isReservedHeader(raw.name))) {
      fail(`${field}.name`, `${field}.name is not a header an argument may set`);
    }
    if (raw.in === 'path' && !names.includes(raw.name)) {
      fail(`${field}.name`, `${field} is a path parameter the path template does not use`);
    }
    const parameter: OperationParameter = {
      name: raw.name,
      in: raw.in,
      // A path parameter is always required: an absent one would leave the template unfilled.
      required: raw.in === 'path' ? true : (raw.required ?? false),
      ...(raw.description !== undefined ? { description: raw.description } : {}),
      schema: raw.schema ?? { type: 'string' },
    };
    checkParameterSchema(parameter, `${field}.schema`);
    return parameter;
  });

  const headers = fixedValues(input.headers, 'header', `${at}.headers`, fail);
  for (const name of Object.keys(headers)) {
    if (seen.has(name.toLowerCase())) fail(`${at}.headers`, `${at}.headers names a declared parameter`);
  }
  const query = fixedValues(input.query, 'query', `${at}.query`, fail);
  for (const name of Object.keys(query)) {
    if (seen.has(name) || seen.has(name.toLowerCase())) fail(`${at}.query`, `${at}.query names a declared parameter`);
    if (graphql && isGraphqlRequestParameter(name)) {
      fail(`${at}.query`, `${at}.query "${name}" would carry a GraphQL request outside the stored document`);
    }
  }
  let pagination: PaginationSpec | undefined;
  if (input.pagination !== undefined) {
    try {
      pagination = parsePaginationSpec(input.pagination);
    } catch (error) {
      const issue = error instanceof z.ZodError ? error.issues[0] : undefined;
      const where = issue?.path.length ? `.${issue.path.join('.')}` : '';
      fail(`${at}.pagination${where}`, `${at}.pagination${where} ${issue?.message ?? 'is invalid'}`);
    }
  }

  const tags = [...new Set(input.tags ?? [])];
  tags.forEach((tag, index) => {
    if (!TAG.test(tag)) fail(`${at}.tags.${index}`, `${at}.tags.${index} must match ${TAG.source}`);
  });

  const operation: RestOperation = {
    name: input.name,
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.description !== undefined ? { description: input.description } : {}),
    tags,
    method: input.method,
    path,
    parameters,
    body,
    risk: input.risk ?? 'unknown',
    headers,
    query,
    ...(pagination ? { pagination } : {}),
    ...(input.response ? { response: input.response } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    ...(graphql ? { graphql } : {}),
  };
  if (bytes(operation) > API_VAULT_LIMITS.maxDefinitionBytes) {
    fail(at, `${at} exceeds ${API_VAULT_LIMITS.maxDefinitionBytes} bytes`);
  }
  return operation;
}

/**
 * URL query parameters a GraphQL server may read as the request itself (GET handlers and persisted
 * query handlers read them before, or instead of, the body). On a GraphQL operation they would let
 * an argument or a fixed value carry a document the stored-document classification never saw, so
 * they are refused, in any case (ADR 0044).
 */
export const GRAPHQL_REQUEST_PARAMETERS = ['query', 'operationname', 'variables', 'extensions'] as const;

export function isGraphqlRequestParameter(name: string): boolean {
  return (GRAPHQL_REQUEST_PARAMETERS as readonly string[]).includes(name.toLowerCase());
}

/**
 * Validate a GraphQL operation's document (ADR 0044): `POST` without a declared body; the document
 * parses; a subscription is refused; a declared `read` holds only queries; a selected mutation is
 * declared `write` or `destructive`; introspection only with `introspection: true`; and the
 * `variables` schema, derived from the document unless given, matches its variable definitions.
 */
function validateGraphql(
  input: OperationInput,
  at: string,
  fail: (field: string, message: string) => never,
): GraphqlSpec {
  const spec = input.graphql as NonNullable<OperationInput['graphql']>;
  const field = `${at}.graphql`;
  if (input.method !== 'POST') fail(`${at}.method`, `${at}.method must be POST for a GraphQL operation`);
  if (input.body)
    fail(`${at}.body`, `${at}.body is built from the GraphQL document; declare graphql.variables instead`);
  let classification: ReturnType<typeof classifyGraphql>;
  try {
    classification = classifyGraphql(parseGraphqlDocument(spec.document), spec.operationName);
  } catch (error) {
    if (error instanceof GraphqlError) return fail(field, `${field}: ${error.message}`);
    throw error;
  }
  const { selected } = classification;
  if (selected.type === 'subscription') fail(field, `${field} selects a subscription, which a REST call cannot read`);
  if (input.risk === 'read' && classification.writes) {
    fail(
      `${at}.risk`,
      `${at}.risk "read" needs a GraphQL document of queries only; it holds a mutation or subscription`,
    );
  }
  if (selected.type === 'mutation' && input.risk !== 'write' && input.risk !== 'destructive') {
    fail(`${at}.risk`, `${at}.risk must be write or destructive for a GraphQL mutation`);
  }
  if (classification.introspection && spec.introspection !== true) {
    fail(field, `${field} selects introspection (__schema or __type); set graphql.introspection to true to allow it`);
  }
  let variables = variablesSchema(selected);
  if (spec.variables !== undefined) {
    const problem = checkVariablesSchema(spec.variables, selected);
    if (problem) fail(`${field}.variables`, `${at}.${problem}`);
    if (bytes(spec.variables) > API_VAULT_LIMITS.maxSchemaBytes) {
      fail(`${field}.variables`, `${field}.variables exceeds ${API_VAULT_LIMITS.maxSchemaBytes} bytes`);
    }
    variables = spec.variables;
  }
  return {
    document: spec.document,
    ...(spec.operationName !== undefined ? { operationName: spec.operationName } : {}),
    persisted: spec.persisted ?? false,
    introspection: spec.introspection ?? false,
    variables,
  };
}

/** The parsed stored definition of an operation, or null when the row is unreadable (fail closed). */
export function parseStoredOperation(json: string): RestOperation | null {
  try {
    const parsed = OperationInput.safeParse(JSON.parse(json));
    return parsed.success ? validateOperation(parsed.data) : null;
  } catch {
    return null;
  }
}

/** The stored definition (what `parseStoredOperation` reads back). */
export function storedOperation(operation: RestOperation): string {
  const { parameters, body, ...rest } = operation;
  return JSON.stringify({
    ...rest,
    parameters: parameters.map((parameter) => ({ ...parameter })),
    ...(body ? { body } : {}),
  });
}

/**
 * Normalize a base URL: absolute, `https` (the destination check allows `http` only for loopback
 * with the operator's private-network opt-in), no credentials, query or fragment, no `%`, empty,
 * `.` or `..` path segment, and no trailing slash. The result is what every request starts with.
 */
export function normalizeBaseUrl(raw: string, field = 'baseUrl'): string {
  const fail = (message: string): never => {
    throw new DefinitionError('invalid_environment', field, message);
  };
  if (hasControl(raw) || /\s/.test(raw)) fail(`${field} holds whitespace or a control character`);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return fail(`${field} must be an absolute URL`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') fail(`${field} must use https`);
  if (url.username || url.password) fail(`${field} must not embed credentials`);
  if (url.search || raw.includes('?')) fail(`${field} must not have a query`);
  if (url.hash || raw.includes('#')) fail(`${field} must not have a fragment`);
  const rawPath = raw.slice(raw.indexOf('//') + 2).replace(/^[^/]*/, '');
  if (rawPath.includes('%') || rawPath.includes('\\')) fail(`${field} path must not be percent-encoded`);
  const prefix = url.pathname.replace(/\/+$/, '');
  for (const segment of prefix.split('/').slice(1)) {
    if (segment === '' || segment === '.' || segment === '..') fail(`${field} path has an empty or dot segment`);
  }
  // The URL parser removes dot segments, so compare against what was sent: a prefix the parser
  // rewrote is refused rather than silently changed.
  if (rawPath.replace(/\/+$/, '') !== prefix) fail(`${field} path must be in normal form`);
  return `${url.origin}${prefix}`;
}

/** Validate environment variables: names, values usable as one path segment. */
export function validateVariables(
  raw: Record<string, string> | undefined,
  field = 'variables',
): Record<string, string> {
  const entries = Object.entries(raw ?? {});
  if (entries.length > API_VAULT_LIMITS.maxVariables) {
    throw new DefinitionError(
      'invalid_environment',
      field,
      `${field} holds more than ${API_VAULT_LIMITS.maxVariables}`,
    );
  }
  const variables: Record<string, string> = {};
  for (const [name, value] of entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!VARIABLE_NAME.test(name)) {
      throw new DefinitionError(
        'invalid_environment',
        field,
        `${field} has a name not matching ${VARIABLE_NAME.source}`,
      );
    }
    // Variables are stored and exported in clear: a secret belongs in the environment credential.
    if (isCredentialName(name)) {
      throw new DefinitionError('invalid_environment', field, `${field} names a credential; ${LITERAL_SECRET_HINT}`);
    }
    if (looksLikeCredential(value)) {
      throw new DefinitionError(
        'invalid_environment',
        `${field}.${name}`,
        `${field}.${name} holds what looks like a credential; ${LITERAL_SECRET_HINT}`,
      );
    }
    const problem = segmentProblem(value);
    if (problem) throw new DefinitionError('invalid_environment', `${field}.${name}`, `${field}.${name} ${problem}`);
    variables[name] = value;
  }
  return variables;
}

/** Validate a credential query parameter name, or null for header placement. */
export function validateCredentialQuery(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  if (!PARAMETER_NAME.test(raw)) {
    throw new DefinitionError(
      'invalid_environment',
      'credentialQuery',
      `credentialQuery must match ${PARAMETER_NAME.source}`,
    );
  }
  return raw;
}

/**
 * Why a value cannot fill one path segment, or null when it can: it must be non-empty, at most 1024
 * characters, without control characters, `/`, `\`, an encoded slash or backslash, and never `.` or
 * `..` (or any `..`). The value is percent-encoded before it is placed, so it cannot add a segment,
 * a query or a fragment; these refusals make an attempt visible instead of encoding it away.
 */
export function segmentProblem(value: string): string | null {
  if (value.length === 0) return 'is empty';
  if (value.length > 1024) return 'is longer than 1024 characters';
  if (hasControl(value)) return 'holds a control character';
  if (value.includes('/') || value.includes('\\')) return 'holds a slash';
  if (/%(2f|5c)/i.test(value)) return 'holds an encoded slash';
  if (value.includes('..') || value === '.') return 'is or holds a dot segment';
  return null;
}
