import { canonicalJson } from '../../policy/canonical-json.js';
import type { ToolRisk } from '../../policy/risk.js';
import { stripHiddenCharacters } from '../../upstream/upstream-error.js';
import { importCurl } from '../import/curl.js';
import { parseImport } from '../import/index.js';
import {
  inferSchema,
  isCredentialHeader,
  isOwnedHeader,
  isSecret,
  jsonBytes,
  operationName,
  tagsOf,
  uniqueName,
} from '../import/shared.js';
import { assertDocumentSize, isRecord, setOwn } from '../import/structured.js';
import {
  ImportError,
  type ImportedAuth,
  type ImportedCollection,
  type Omission,
  type OmissionCode,
  Omissions,
} from '../import/types.js';
import { looksLikeCredential } from '../literal-secrets.js';
import {
  API_VAULT_LIMITS,
  DECLARED_RISKS,
  DefinitionError,
  HTTP_METHODS,
  type HttpMethod,
  normalizeBaseUrl,
  type OperationInput,
  type RestOperation,
  validateVariables,
  variableRefs,
} from '../model.js';
import { extractMarkdown, type MarkdownEndpoint } from './markdown.js';
import { parseSourceUrl, sourceProvenance } from './source-url.js';
import {
  excerpt,
  findSecrets,
  findSuspiciousInstructions,
  MAX_FINDINGS,
  type SecretFinding,
  type SuspiciousInstruction,
  suspiciousKind,
} from './untrusted.js';

/**
 * Drafting a REST collection from material an agent already read (ADR 0037). The agent fetches and
 * understands documentation with its own model; this module turns what it passes (the source text
 * and, optionally, its own structured reading) into a reviewable draft with deterministic rules
 * only: the import parsers for OpenAPI, Postman and cURL, the Markdown reader for prose docs, JSON
 * examples turned into schemas of types (never values), and a merge by method and path that
 * reports where sources disagree.
 *
 * The source is untrusted data. Nothing in it can choose the destination (the base URL comes only
 * from the caller's explicit `baseUrl`), a credential (credential-looking literals are dropped and
 * reported, never stored), a lower risk than the method implies, an approval, a policy or a save:
 * the draft is inert, and text that reads like an instruction is flagged and kept out of every
 * stored title and description.
 */

export const DRAFT_FORMATS = ['auto', 'markdown', 'openapi', 'postman', 'curl', 'collection'] as const;
export type DraftFormat = (typeof DRAFT_FORMATS)[number];

export const DRAFT_LIMITS = {
  /** Operations one draft holds; more are listed as an omission. */
  maxOperations: 250,
  /** The stored draft, serialized. */
  maxDraftBytes: 1024 * 1024,
  /** Structured hints the caller may pass. */
  maxHints: 250,
  /** Entries per report list (conflicts, missing inputs). */
  maxReport: 200,
} as const;

export const MISSING_INPUT_CODES = [
  'base_url',
  'credential',
  'credential_type',
  'method',
  'parameter_example',
  'body_example',
  'variable',
  'operations',
] as const;
export type MissingInputCode = (typeof MISSING_INPUT_CODES)[number];

export interface MissingInput {
  code: MissingInputCode;
  at: string;
  message: string;
  /** Choices the source suggests (origins, methods); unverified, for the person to confirm. */
  candidates?: string[];
}

export const CONFLICT_CODES = [
  'type_mismatch',
  'duplicate_name',
  'different_origin',
  'auth_mismatch',
  'fixed_value_mismatch',
  'risk_raised',
] as const;
export type DraftConflictCode = (typeof CONFLICT_CODES)[number];

export interface DraftConflict {
  code: DraftConflictCode;
  at: string;
  message: string;
}

/** A parameter of the caller's structured reading of the docs. */
export interface DraftHintParameter {
  name: string;
  in: 'path' | 'query' | 'header' | 'body';
  required?: boolean | undefined;
  type?: string | undefined;
  description?: string | undefined;
  /** Only whether an example exists matters; its value becomes a type, never stored. */
  example?: unknown;
}

/** One endpoint as the calling agent understood it (plain language turned into structure). */
export interface DraftHint {
  name?: string | undefined;
  title?: string | undefined;
  description?: string | undefined;
  method?: HttpMethod | undefined;
  path: string;
  risk?: ToolRisk | undefined;
  tags?: string[] | undefined;
  parameters?: DraftHintParameter[] | undefined;
  requestExample?: unknown;
  responseExample?: unknown;
}

export interface DraftInput {
  source?: string | undefined;
  format?: DraftFormat | undefined;
  sourceUrl?: string | undefined;
  baseUrl?: string | undefined;
  title?: string | undefined;
  auth?: ImportedAuth | undefined;
  variables?: Record<string, string> | undefined;
  operations?: DraftHint[] | undefined;
}

/** What is stored and reviewed: never a secret, never an instruction from the source acted on. */
export interface DraftContent {
  v: 1;
  format: Exclude<DraftFormat, 'auto'> | 'hints';
  title: string | null;
  /** Provenance only: origin and path of the page the agent read; never fetched. */
  sourceUrl: string | null;
  /** SHA-256 of the source text, so a reviewer can tell which document a draft came from. */
  sourceDigest: string | null;
  /** Only ever the caller's explicit `baseUrl`, normalized; null when it gave none. */
  baseUrl: string | null;
  variables: Record<string, string>;
  auth: ImportedAuth | null;
  operations: RestOperation[];
  missingInputs: MissingInput[];
  conflicts: DraftConflict[];
  omissions: Omission[];
  secretsRemoved: SecretFinding[];
  suspiciousInstructions: SuspiciousInstruction[];
  /** Totals, when a list was cut at its bound. */
  counts: { secretsRemoved: number; suspiciousInstructions: number };
}

/** A draft refused as a whole; nothing is stored. Messages never hold a value from the source. */
export class DraftError extends Error {
  override name = 'DraftError';
  constructor(
    readonly code:
      | 'invalid_draft'
      | 'invalid_base_url'
      | 'draft_too_large'
      | 'invalid_import'
      | 'import_too_large'
      | 'import_too_complex'
      | 'unsupported_ref',
    message: string,
  ) {
    super(message);
  }
}

/** Validate a merged operation the way the management routes would. */
export type OperationCheck = (input: OperationInput, field: string) => RestOperation | { message: string };

interface ParameterCandidate {
  name: string;
  in: 'path' | 'query' | 'header';
  required: boolean;
  schemas: { at: string; schema: Record<string, unknown> }[];
  description?: string;
  hasExample: boolean;
}

interface Candidate {
  at: string;
  method: HttpMethod;
  path: string;
  origin?: string;
  name?: string;
  explicitName: boolean;
  title?: string;
  description?: string;
  tags: string[];
  risk?: ToolRisk;
  parameters: ParameterCandidate[];
  /** Body schemas: from a specification (kept as written) or inferred from an example. */
  bodies: { at: string; schema: Record<string, unknown>; fromSpec: boolean; required: boolean }[];
  /** Properties of the body named in a parameter table. */
  bodyFields: { name: string; required: boolean; type?: string; description?: string; hasExample: boolean }[];
  responses: { at: string; schema: Record<string, unknown> }[];
  headers: Record<string, string>;
  query: Record<string, string>;
  extra: Pick<OperationInput, 'pagination' | 'response' | 'timeoutMs'>;
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** The digest a draft is identified by, and that an approval of a test request binds. */
export function draftDigest(content: DraftContent): Promise<string> {
  return sha256(canonicalJson(content));
}

const RISK_RANK: Record<ToolRisk, number> = { read: 0, write: 1, unknown: 1, destructive: 2 };

/** The risk a method implies: what a source may raise, never lower. */
export function methodRisk(method: HttpMethod): ToolRisk {
  if (method === 'GET' || method === 'HEAD') return 'read';
  return method === 'DELETE' ? 'destructive' : 'write';
}

const routeKey = (method: string, path: string) => `${method} ${path.replace(/\{[^{}]*\}/g, '{}')}`;

function schemaOfType(type: string | undefined): Record<string, unknown> {
  if (!type) return { type: 'string' };
  return { type: ['string', 'integer', 'number', 'boolean', 'array', 'object'].includes(type) ? type : 'string' };
}

const typeList = (schema: Record<string, unknown>): string[] =>
  typeof schema.type === 'string' ? [schema.type] : Array.isArray(schema.type) ? (schema.type as string[]) : [];

/**
 * Two schemas of one value merged. Matching objects merge their properties, matching arrays their
 * items; `integer` and `number` become `number`; any other disagreement is a `type_mismatch`
 * conflict and the value accepts either type. Only types are compared, never values.
 */
function mergeSchemas(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  at: string,
  conflicts: Report<DraftConflict>,
  depth = 0,
): Record<string, unknown> {
  const ta = typeList(a);
  const tb = typeList(b);
  if (ta.length === 0) return b;
  if (tb.length === 0 || depth > 16) return a;
  const same = ta.length === tb.length && ta.every((type) => tb.includes(type));
  if (same && ta.length === 1 && ta[0] === 'object') {
    const properties: Record<string, unknown> = {};
    const pa = isRecord(a.properties) ? a.properties : {};
    const pb = isRecord(b.properties) ? b.properties : {};
    for (const key of new Set([...Object.keys(pa), ...Object.keys(pb)])) {
      const left = isRecord(pa[key]) ? (pa[key] as Record<string, unknown>) : undefined;
      const right = isRecord(pb[key]) ? (pb[key] as Record<string, unknown>) : undefined;
      setOwn(
        properties,
        key,
        left && right ? mergeSchemas(left, right, `${at}.${key}`, conflicts, depth + 1) : (left ?? right ?? {}),
      );
    }
    return { ...a, properties };
  }
  if (same && ta.length === 1 && ta[0] === 'array') {
    const ia = isRecord(a.items) ? a.items : undefined;
    const ib = isRecord(b.items) ? b.items : undefined;
    if (ia && ib) return { ...a, items: mergeSchemas(ia, ib, `${at}[]`, conflicts, depth + 1) };
    return ia ? a : b;
  }
  if (same) return a;
  const all = [...new Set([...ta, ...tb])];
  if (all.every((type) => type === 'integer' || type === 'number')) return { ...a, type: 'number' };
  conflicts.add({
    code: 'type_mismatch',
    at,
    message: `${at}: the sources disagree on the type (${[...new Set(ta)].join('/')} and ${[...new Set(tb)].join('/')}); the draft accepts either`,
  });
  return { type: all };
}

/** A bounded report list: the first entries, and how many there were. */
class Report<T> {
  readonly list: T[] = [];
  total = 0;
  constructor(private readonly max: number) {}
  add(entry: T): void {
    this.total++;
    if (this.list.length < this.max) this.list.push(entry);
  }
}

function emptyCandidate(at: string, method: HttpMethod, path: string): Candidate {
  return {
    at,
    method,
    path,
    explicitName: false,
    tags: [],
    parameters: [],
    bodies: [],
    bodyFields: [],
    responses: [],
    headers: {},
    query: {},
    extra: {},
  };
}

function fromOperationInput(
  input: OperationInput,
  at: string,
  fromSpec: boolean,
  origin?: string,
  named = fromSpec,
): Candidate {
  const candidate = emptyCandidate(at, input.method, input.path);
  if (origin) candidate.origin = origin;
  if (input.name) {
    candidate.name = input.name;
    candidate.explicitName = named;
  }
  if (input.title) candidate.title = input.title;
  if (input.description) candidate.description = input.description;
  candidate.tags = input.tags ?? [];
  if (input.risk) candidate.risk = input.risk;
  for (const parameter of input.parameters ?? []) {
    candidate.parameters.push({
      name: parameter.name,
      in: parameter.in,
      required: parameter.required === true || parameter.in === 'path',
      schemas: parameter.schema ? [{ at, schema: parameter.schema }] : [],
      ...(parameter.description ? { description: parameter.description } : {}),
      // A specification documents a parameter's shape; whether it has a usable example is unknown.
      hasExample: !fromSpec,
    });
  }
  if (input.body?.schema) {
    candidate.bodies.push({ at, schema: input.body.schema, fromSpec, required: input.body.required === true });
  }
  candidate.headers = { ...(input.headers ?? {}) };
  candidate.query = { ...(input.query ?? {}) };
  if (input.pagination) candidate.extra.pagination = input.pagination;
  if (input.response) candidate.extra.response = input.response;
  if (input.timeoutMs) candidate.extra.timeoutMs = input.timeoutMs;
  return candidate;
}

function fromMarkdown(endpoint: MarkdownEndpoint): Candidate {
  const at = `line ${endpoint.line}`;
  const candidate = emptyCandidate(at, endpoint.method, endpoint.path);
  if (endpoint.origin) candidate.origin = endpoint.origin;
  if (endpoint.title) candidate.title = endpoint.title;
  if (endpoint.description) candidate.description = endpoint.description;
  for (const entry of endpoint.query) {
    candidate.parameters.push({
      name: entry.name,
      in: 'query',
      required: false,
      schemas: [],
      hasExample: entry.hasExample,
    });
  }
  for (const parameter of endpoint.parameters) {
    if (parameter.in === 'body') {
      candidate.bodyFields.push({
        name: parameter.name,
        required: parameter.required,
        ...(parameter.type ? { type: parameter.type } : {}),
        ...(parameter.description ? { description: parameter.description } : {}),
        hasExample: parameter.hasExample,
      });
      continue;
    }
    candidate.parameters.push({
      name: parameter.name,
      in: parameter.in,
      required: parameter.required,
      schemas: parameter.type ? [{ at, schema: schemaOfType(parameter.type) }] : [],
      ...(parameter.description ? { description: parameter.description } : {}),
      hasExample: parameter.hasExample,
    });
  }
  for (const example of endpoint.requestExamples) {
    candidate.bodies.push({
      at: `line ${example.line}`,
      schema: inferSchema(example.value),
      fromSpec: false,
      required: false,
    });
  }
  for (const example of endpoint.responseExamples) {
    candidate.responses.push({ at: `line ${example.line}`, schema: inferSchema(example.value) });
  }
  return candidate;
}

function fromHint(hint: DraftHint, index: number): Candidate | null {
  if (!hint.method) return null;
  const at = `operations.${index}`;
  const candidate = emptyCandidate(at, hint.method, hint.path);
  if (hint.name) {
    candidate.name = hint.name;
    candidate.explicitName = true;
  }
  if (hint.title) candidate.title = hint.title;
  if (hint.description) candidate.description = hint.description;
  candidate.tags = hint.tags ?? [];
  if (hint.risk) candidate.risk = hint.risk;
  for (const parameter of hint.parameters ?? []) {
    const hasExample = parameter.example !== undefined && parameter.example !== null && parameter.example !== '';
    if (parameter.in === 'body') {
      candidate.bodyFields.push({
        name: parameter.name,
        required: parameter.required === true,
        ...(parameter.type ? { type: parameter.type } : {}),
        ...(parameter.description ? { description: parameter.description } : {}),
        hasExample,
      });
      continue;
    }
    candidate.parameters.push({
      name: parameter.name,
      in: parameter.in,
      required: parameter.required === true || parameter.in === 'path',
      schemas: parameter.type
        ? [{ at, schema: schemaOfType(parameter.type) }]
        : hasExample
          ? [{ at, schema: inferSchema(parameter.example) }]
          : [],
      ...(parameter.description ? { description: parameter.description } : {}),
      hasExample,
    });
  }
  if (hint.requestExample !== undefined) {
    candidate.bodies.push({ at, schema: inferSchema(hint.requestExample), fromSpec: false, required: false });
  }
  if (hint.responseExample !== undefined) candidate.responses.push({ at, schema: inferSchema(hint.responseExample) });
  return candidate;
}

/** The format of an `auto` source: a structured document, a cURL script, or prose. */
function detectFormat(text: string): Exclude<DraftFormat, 'auto'> {
  const trimmed = text.trimStart();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return 'openapi';
  if (/^\s*(openapi|swagger)\s*:/m.test(text.split('\n').slice(0, 40).join('\n'))) return 'openapi';
  const first = text.split('\n').find((line) => line.trim() !== '') ?? '';
  if (/^\s*(\$\s+)?curl(\s|$)/.test(first)) return 'curl';
  return 'markdown';
}

/** The page the agent read, checked as an absolute http(s) URL; what is stored is decided later. */
function provenance(raw: string | undefined): URL | null {
  try {
    return parseSourceUrl(raw);
  } catch {
    throw new DraftError('invalid_draft', 'sourceUrl must be an absolute http(s) URL');
  }
}

interface Parsed {
  format: DraftContent['format'];
  title?: string;
  candidates: Candidate[];
  auth: ImportedAuth[];
  origins: string[];
  ambiguous: MissingInput[];
  omissions: Omission[];
}

function fromImported(parsed: ImportedCollection, fromSpec: boolean, label: (index: number) => string): Parsed {
  const origins = parsed.environments.flatMap((environment) => (environment.baseUrl ? [environment.baseUrl] : []));
  return {
    format: parsed.format === 'collection' ? 'collection' : (parsed.format as DraftContent['format']),
    ...(parsed.title ? { title: parsed.title } : {}),
    // Postman request names are the author's names too; cURL names are generated from the path.
    candidates: parsed.operations.map((operation, index) =>
      fromOperationInput(operation, label(index), fromSpec, undefined, fromSpec || parsed.format === 'postman'),
    ),
    auth: parsed.auth ? [parsed.auth] : [],
    origins,
    ambiguous: [],
    omissions: parsed.omissions,
  };
}

/** Read the source in its format; prose goes through the Markdown reader and its cURL blocks. */
function readSource(text: string, format: DraftFormat): Parsed {
  const kind = format === 'auto' ? detectFormat(text) : format;
  if (kind === 'markdown') return readMarkdown(text);
  try {
    if (kind === 'curl') return fromImported(importCurl(text), false, (index) => `command ${index + 1}`);
    const parsed = parseImport(format === 'auto' ? 'auto' : kind, text);
    if (parsed.format === 'dotenv' || parsed.format === 'postman_environment') {
      throw new DraftError('invalid_draft', 'An environment file holds no endpoints; draft from API documentation');
    }
    return fromImported(
      parsed,
      parsed.format === 'openapi' || parsed.format === 'collection',
      (index) => `#/operations/${index}`,
    );
  } catch (error) {
    // `auto` read something that only looked structured (a JSON example, a YAML snippet): prose.
    if (format === 'auto' && error instanceof ImportError && error.code === 'invalid_import') return readMarkdown(text);
    throw error;
  }
}

function readMarkdown(text: string): Parsed {
  const extract = extractMarkdown(text);
  const omissions = new Omissions();
  const candidates = extract.endpoints.map(fromMarkdown);
  const auth: ImportedAuth[] = extract.endpoints.flatMap((endpoint) => (endpoint.auth ? [endpoint.auth] : []));
  const origins = [...extract.origins];
  for (const block of extract.curl) {
    try {
      const parsed = importCurl(block.text);
      for (const omission of parsed.omissions) omissions.add(omission.code, `line ${block.line}`, omission.message);
      parsed.operations.forEach((operation) => {
        const origin = parsed.environments[0]?.baseUrl;
        candidates.push(fromOperationInput(operation, `line ${block.line}`, false, origin));
      });
      if (parsed.auth) auth.push(parsed.auth);
      for (const environment of parsed.environments) if (environment.baseUrl) origins.push(environment.baseUrl);
    } catch (error) {
      if (!(error instanceof ImportError)) throw error;
      omissions.add(
        'invalid_operation',
        `line ${block.line}`,
        `the cURL block at line ${block.line} could not be read`,
      );
    }
  }
  return {
    format: 'markdown',
    ...(extract.title ? { title: extract.title } : {}),
    candidates,
    auth,
    origins,
    ambiguous: extract.ambiguous.map((entry) => ({
      code: 'method' as const,
      at: `line ${entry.line}`,
      message:
        entry.reason === 'no_method'
          ? `${entry.path} is mentioned without an HTTP method; confirm the method with the user`
          : `${entry.path} is mentioned with several methods; confirm which ones exist`,
      ...(entry.candidates.length > 0 ? { candidates: entry.candidates } : {}),
    })),
    omissions: omissions.done(),
  };
}

/** Text from the source fit for a stored title or description, or null with the finding recorded. */
function cleanText(
  text: string | undefined,
  max: number,
  at: string,
  suspicious: Report<SuspiciousInstruction>,
): string | undefined {
  if (text === undefined) return undefined;
  const kind = suspiciousKind(text);
  if (kind) {
    // Kept out of the definition: a stored description is what later agents read as a tool's docs.
    suspicious.add({ at, kind, excerpt: excerpt(text) });
    return undefined;
  }
  const visible = stripHiddenCharacters(text).replace(/\s+/g, ' ').trim();
  return visible === '' ? undefined : visible.slice(0, max);
}

/** Strip the base URL's path prefix from a path written in full (`/v1/users` under `.../v1`). */
function relativeTo(path: string, basePath: string): string {
  if (basePath === '' || basePath === '/') return path;
  if (path === basePath) return '/';
  return path.startsWith(`${basePath}/`) ? path.slice(basePath.length) : path;
}

/**
 * Every string of the draft that looks like a credential, or holds one of the values found in the
 * source, replaced; fixed header and query values and variables holding one are dropped instead.
 */
function scrubDraft(content: DraftContent, values: readonly string[], found: Report<SecretFinding>): void {
  const secret = (text: string) =>
    looksLikeCredential(text) || values.some((value) => value.length >= 6 && text.includes(value));
  const walk = (node: unknown, at: string): unknown => {
    if (typeof node === 'string') {
      if (!secret(node)) return node;
      found.add({ at, kind: 'draft_value' });
      return '[redacted]';
    }
    if (Array.isArray(node)) return node.map((entry, index) => walk(entry, `${at}[${index}]`));
    if (!isRecord(node)) return node;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) setOwn(out, key, walk(value, `${at}.${key}`));
    return out;
  };
  const dropSecrets = (values: Record<string, string>, at: string) => {
    for (const [name, value] of Object.entries(values)) {
      if (secret(value) || isSecret(name, value)) {
        found.add({ at: `${at}.${name}`, kind: 'draft_value' });
        delete values[name];
      }
    }
  };
  for (const operation of content.operations) {
    dropSecrets(operation.headers, `operations.${operation.name}.headers`);
    dropSecrets(operation.query, `operations.${operation.name}.query`);
  }
  dropSecrets(content.variables, 'variables');
  content.operations = content.operations.map(
    (operation) => walk(operation, `operations.${operation.name}`) as RestOperation,
  );
  if (content.title !== null) content.title = walk(content.title, 'title') as string;
}

/**
 * Build a draft from the caller's input. Deterministic: the same input gives the same draft (and
 * digest). Throws {@link DraftError} for input refused as a whole (an unreadable document beyond
 * the import bounds, an invalid base URL or variable, a draft too large to store).
 */
export async function buildDraft(input: DraftInput, check: OperationCheck): Promise<DraftContent> {
  const source = input.source ?? '';
  try {
    assertDocumentSize(source);
  } catch (error) {
    if (error instanceof ImportError) throw new DraftError(error.code, error.message);
    throw error;
  }
  let baseUrl: string | null = null;
  let variables: Record<string, string> = {};
  try {
    if (input.baseUrl !== undefined) baseUrl = normalizeBaseUrl(input.baseUrl, 'baseUrl');
    variables = validateVariables(input.variables, 'variables');
  } catch (error) {
    if (error instanceof DefinitionError) {
      throw new DraftError(error.field === 'baseUrl' ? 'invalid_base_url' : 'invalid_draft', error.message);
    }
    throw error;
  }
  const sourceUrl = provenance(input.sourceUrl);
  if ((input.operations?.length ?? 0) > DRAFT_LIMITS.maxHints) {
    throw new DraftError('invalid_draft', `operations holds more than ${DRAFT_LIMITS.maxHints} entries`);
  }
  if (input.operations && jsonBytes(input.operations) > DRAFT_LIMITS.maxDraftBytes) {
    throw new DraftError('draft_too_large', `operations exceeds ${DRAFT_LIMITS.maxDraftBytes} bytes`);
  }

  const suspicious = new Report<SuspiciousInstruction>(MAX_FINDINGS);
  const secrets = new Report<SecretFinding>(MAX_FINDINGS);
  const conflicts = new Report<DraftConflict>(DRAFT_LIMITS.maxReport);
  const missing = new Report<MissingInput>(DRAFT_LIMITS.maxReport);
  const omissions = new Omissions();

  const scanned = findSuspiciousInstructions(source);
  for (const finding of scanned.findings) suspicious.add(finding);
  suspicious.total += scanned.total - scanned.findings.length;
  const found = findSecrets(source);
  for (const finding of found.findings) secrets.add(finding);
  secrets.total += found.total - found.findings.length;

  let parsed: Parsed = {
    format: 'hints',
    candidates: [],
    auth: [],
    origins: [],
    ambiguous: [],
    omissions: [],
  };
  if (source.trim() !== '') {
    try {
      parsed = readSource(source, input.format ?? 'auto');
    } catch (error) {
      if (error instanceof ImportError) throw new DraftError(error.code, error.message);
      throw error;
    }
  }
  for (const omission of parsed.omissions) omissions.add(omission.code as OmissionCode, omission.at, omission.message);
  for (const entry of parsed.ambiguous) missing.add(entry);

  // The caller's own reading of the docs comes first: its names and descriptions win.
  const hints: Candidate[] = [];
  (input.operations ?? []).forEach((hint, index) => {
    const candidate = fromHint(hint, index);
    if (candidate) hints.push(candidate);
    else {
      missing.add({
        code: 'method',
        at: `operations.${index}`,
        message: `operations.${index} (${hint.path}) has no method; confirm it with the user`,
        candidates: [...HTTP_METHODS],
      });
    }
  });

  const base = baseUrl ? new URL(baseUrl) : null;
  const basePath = base ? base.pathname.replace(/\/+$/, '') : '';
  const merged = new Map<string, Candidate[]>();
  for (const candidate of [...hints, ...parsed.candidates]) {
    if (candidate.origin && base && candidate.origin !== base.origin) {
      conflicts.add({
        code: 'different_origin',
        at: candidate.at,
        message: `${candidate.at} names another host (${new URL(candidate.origin).host}) than baseUrl; the draft sends only to baseUrl`,
      });
    }
    candidate.path = relativeTo(candidate.path, basePath);
    const key = routeKey(candidate.method, candidate.path);
    // Appended in place: copying the group per candidate is quadratic in a source that repeats one route.
    const group = merged.get(key);
    if (group) group.push(candidate);
    else merged.set(key, [candidate]);
  }

  // Auth: the caller's explicit declaration, else what the source shows; disagreements are reported.
  const declared = parsed.auth;
  let auth: ImportedAuth | null = input.auth ?? declared[0] ?? null;
  for (const other of declared) {
    if (auth && canonicalJson(other) !== canonicalJson(auth)) {
      conflicts.add({
        code: 'auth_mismatch',
        at: 'auth',
        message: `the source shows more than one way to send the credential (${auth.type}${auth.name ? ` ${auth.in ?? 'header'} ${auth.name}` : ''} is used)`,
      });
      break;
    }
  }
  if (auth?.type === 'api_key' && !auth.name) auth = { ...auth, in: auth.in ?? 'header' };

  const operations: RestOperation[] = [];
  const taken = new Set<string>();
  /** Credential placements read from parameters that carry the credential. */
  const inferred: ImportedAuth[] = [];
  let index = 0;
  for (const group of merged.values()) {
    if (operations.length >= DRAFT_LIMITS.maxOperations) {
      omissions.add(
        'truncated',
        'operations',
        `more than ${DRAFT_LIMITS.maxOperations} operations; the rest were not drafted`,
      );
      break;
    }
    const first = group[0] as Candidate;
    const field = `operations.${index++}`;
    // Names the source chose (an operationId, the caller's own); generated names follow the path as drafted.
    const named = group.find((candidate) => candidate.explicitName && candidate.name);
    const wanted = named?.name ?? operationName(`${first.method}_${first.path}`);
    if (taken.has(wanted) && named?.explicitName) {
      conflicts.add({
        code: 'duplicate_name',
        at: field,
        message: `two routes are named "${wanted}"; ${first.method} ${first.path} was renamed`,
      });
    }
    const name = uniqueName(/^[a-z][a-z0-9_]{0,63}$/.test(wanted) ? wanted : operationName(wanted), taken);
    const at = `operations.${name}`;

    const parameters = new Map<string, ParameterCandidate>();
    for (const candidate of group) {
      for (const parameter of candidate.parameters) {
        const key = `${parameter.in}:${parameter.name}`;
        const known = parameters.get(key);
        if (!known) parameters.set(key, { ...parameter, schemas: [...parameter.schemas] });
        else {
          known.required ||= parameter.required;
          known.hasExample ||= parameter.hasExample;
          known.schemas.push(...parameter.schemas);
          known.description ??= parameter.description;
        }
      }
    }
    for (const match of first.path.matchAll(/\{([A-Za-z_][A-Za-z0-9_.-]{0,63})\}/g)) {
      const key = `path:${match[1]}`;
      if (!parameters.has(key) && !variableRefs(first.path).includes(match[1] as string)) {
        parameters.set(key, { name: match[1] as string, in: 'path', required: true, schemas: [], hasExample: false });
      }
    }
    const parameterInputs: NonNullable<OperationInput['parameters']> = [];
    for (const parameter of parameters.values()) {
      // A parameter that carries the credential is the credential's placement, never a parameter.
      if (
        (parameter.in === 'header' && isCredentialHeader(parameter.name)) ||
        (parameter.in === 'query' && isSecret(parameter.name))
      ) {
        omissions.add(
          'credential_parameter',
          `${at}.parameters.${parameter.name}`,
          `${at}: ${parameter.in} "${parameter.name}" carries the credential; it is the credential's placement, not a parameter`,
        );
        inferred.push({ type: 'api_key', in: parameter.in, name: parameter.name });
        continue;
      }
      if (parameter.in === 'header' && isOwnedHeader(parameter.name)) {
        omissions.add(
          'reserved_header',
          `${at}.parameters.${parameter.name}`,
          `${at}: header "${parameter.name}" is set by the gateway`,
        );
        continue;
      }
      let schema: Record<string, unknown> | undefined;
      for (const entry of parameter.schemas) {
        schema = schema
          ? mergeSchemas(schema, entry.schema, `${at}.parameters.${parameter.name}`, conflicts)
          : entry.schema;
      }
      const description = cleanText(
        parameter.description,
        1000,
        `${at}.parameters.${parameter.name}.description`,
        suspicious,
      );
      parameterInputs.push({
        name: parameter.name,
        in: parameter.in,
        required: parameter.required,
        schema: scalarSchema(schema ?? { type: 'string' }),
        ...(description ? { description } : {}),
      });
      if (parameter.required && !parameter.hasExample) {
        missing.add({
          code: 'parameter_example',
          at: `${at}.parameters.${parameter.name}`,
          message: `${name} needs ${parameter.in} parameter "${parameter.name}" and the source gives no example value; ask the user for one before a test`,
        });
      }
    }

    let body: OperationInput['body'];
    const spec = group.flatMap((candidate) => candidate.bodies).find((entry) => entry.fromSpec);
    const fields = group.flatMap((candidate) => candidate.bodyFields);
    if (spec) body = { required: spec.required, schema: spec.schema };
    else {
      let schema: Record<string, unknown> | undefined;
      for (const entry of group.flatMap((candidate) => candidate.bodies)) {
        schema = schema ? mergeSchemas(schema, entry.schema, `${at}.body`, conflicts) : entry.schema;
      }
      if (fields.length > 0) {
        const properties: Record<string, unknown> = {};
        const required: string[] = [];
        for (const field of fields) {
          setOwn(properties, field.name, schemaOfType(field.type));
          if (field.required && !required.includes(field.name)) required.push(field.name);
        }
        const table = { type: 'object', properties, ...(required.length > 0 ? { required } : {}) };
        schema = schema ? mergeSchemas(schema, table, `${at}.body`, conflicts) : table;
      }
      if (schema) body = { required: fields.some((field) => field.required), schema };
      if (schema && jsonBytes(schema) > API_VAULT_LIMITS.maxSchemaBytes) {
        omissions.add('schema_truncated', at, `${at} body schema is too large; the body accepts any object`);
        body = { required: false, schema: { type: 'object' } };
      }
      const exampled =
        group.some((candidate) => candidate.bodies.length > 0) || fields.some((field) => field.hasExample);
      if (body && !exampled && (first.method === 'POST' || first.method === 'PUT' || first.method === 'PATCH')) {
        missing.add({
          code: 'body_example',
          at: `${at}.body`,
          message: `${name} sends a body the source shows no example of; ask the user for one before a test`,
        });
      }
    }
    if (body && (first.method === 'GET' || first.method === 'HEAD')) {
      omissions.add('non_json_body', at, `${at} has a body, which is not sent on ${first.method}`);
      body = undefined;
    }
    let response: Record<string, unknown> | undefined;
    for (const entry of group.flatMap((candidate) => candidate.responses)) {
      response = response ? mergeSchemas(response, entry.schema, `${at}.response`, conflicts) : entry.schema;
    }

    // Risk: the method decides the floor; a source may only raise it.
    const implied = methodRisk(first.method);
    let risk: ToolRisk = implied;
    for (const candidate of group) {
      const said =
        candidate.risk && (DECLARED_RISKS as readonly string[]).includes(candidate.risk) ? candidate.risk : undefined;
      if (said && RISK_RANK[said] > RISK_RANK[risk]) risk = said;
      if (said && RISK_RANK[said] < RISK_RANK[implied]) {
        conflicts.add({
          code: 'risk_raised',
          at,
          message: `${at}: the source calls ${first.method} ${first.path} "${said}"; the draft keeps "${implied}", the least a ${first.method} implies`,
        });
      }
    }

    const headers: Record<string, string> = {};
    const query: Record<string, string> = {};
    for (const candidate of group) {
      for (const [kind, values, into] of [
        ['headers', candidate.headers, headers],
        ['query', candidate.query, query],
      ] as const) {
        for (const [key, value] of Object.entries(values)) {
          if (Object.hasOwn(into, key) && into[key] !== value) {
            conflicts.add({
              code: 'fixed_value_mismatch',
              at: `${at}.${kind}.${key}`,
              message: `${at}.${kind}.${key} has two different fixed values; the first is kept`,
            });
          } else into[key] = value;
        }
      }
    }
    const title = cleanText(group.find((c) => c.title)?.title, 200, `${at}.title`, suspicious);
    const descriptionText = group.find((c) => c.description)?.description;
    const description = cleanText(descriptionText, 4000, `${at}.description`, suspicious);
    // A loop, not a spread: a source that repeats one route makes a group too long for call arguments.
    const extra = {} as Candidate['extra'];
    for (const candidate of group) Object.assign(extra, candidate.extra);
    const responseDescription = extra.response?.description
      ? cleanText(extra.response.description, 1000, `${at}.response.description`, suspicious)
      : undefined;
    const operationInput: OperationInput = {
      name,
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      tags: tagsOf(group.flatMap((candidate) => candidate.tags)).slice(0, API_VAULT_LIMITS.maxTags),
      method: first.method,
      path: first.path,
      parameters: parameterInputs,
      ...(body ? { body } : {}),
      risk,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(Object.keys(query).length > 0 ? { query } : {}),
      ...(extra.pagination ? { pagination: extra.pagination } : {}),
      ...(responseDescription ? { response: { description: responseDescription } } : {}),
      ...(extra.timeoutMs ? { timeoutMs: extra.timeoutMs } : {}),
    };
    const checked = check(operationInput, at);
    if ('message' in checked) {
      taken.delete(name);
      omissions.add('invalid_operation', at, checked.message);
      continue;
    }
    operations.push(checked);
  }

  if (!auth && inferred[0]) auth = inferred[0];

  if (operations.length === 0) {
    missing.add({
      code: 'operations',
      at: 'source',
      message:
        'No endpoint was found. Pass the API reference itself (OpenAPI, cURL examples, or Markdown that names METHOD /path), or your own structured reading in operations',
    });
  }
  if (!baseUrl) {
    const candidates = [
      ...new Set(parsed.origins.concat(parsed.candidates.flatMap((c) => (c.origin ? [c.origin] : [])))),
    ]
      .filter((value) => /^https?:\/\//.test(value))
      .slice(0, 5);
    missing.add({
      code: 'base_url',
      at: 'baseUrl',
      message:
        'No baseUrl was given. Confirm the API base URL with the user and pass it as baseUrl; a URL written in the source is never used on its own',
      ...(candidates.length > 0 ? { candidates } : {}),
    });
  }
  if (auth) {
    missing.add({
      code: 'credential',
      at: 'credential',
      message: `The API takes a ${auth.type} credential${auth.type === 'api_key' ? ` in ${auth.in ?? 'header'} "${auth.name ?? '?'}"` : ''}. Ask the user to store it in the console as an environment credential; never ask them to paste it to you`,
    });
  } else {
    missing.add({
      code: 'credential_type',
      at: 'auth',
      message:
        'The source shows no credential. If the API needs one, ask the user for its type and where it goes (never its value) and pass auth',
    });
  }
  const known = new Set(Object.keys(variables));
  for (const operation of operations) {
    const refs = [
      ...variableRefs(operation.path),
      ...Object.values(operation.headers).flatMap(variableRefs),
      ...Object.values(operation.query).flatMap(variableRefs),
    ];
    for (const ref of new Set(refs)) {
      if (known.has(ref)) continue;
      missing.add({
        code: 'variable',
        at: `operations.${operation.name}`,
        message: `${operation.name} uses environment variable "${ref}", which no value was given for; pass it in variables (never a secret)`,
      });
    }
  }

  const content: DraftContent = {
    v: 1,
    format: source.trim() === '' ? 'hints' : parsed.format,
    title: cleanText(input.title ?? parsed.title, 200, 'title', suspicious) ?? null,
    sourceUrl: null,
    sourceDigest: source === '' ? null : await sha256(source),
    baseUrl,
    variables,
    auth,
    operations,
    missingInputs: [],
    conflicts: [],
    omissions: [],
    secretsRemoved: [],
    suspiciousInstructions: [],
    counts: { secretsRemoved: 0, suspiciousInstructions: 0 },
  };
  scrubDraft(content, found.values, secrets);
  if (sourceUrl) {
    // Provenance only, and shown on the approval page: a path that holds a credential is dropped.
    const kept = sourceProvenance(sourceUrl, found.values);
    content.sourceUrl = kept.text;
    if (kept.removed) secrets.add({ at: 'sourceUrl', kind: 'credential_literal' });
  }
  content.missingInputs = missing.list;
  content.conflicts = conflicts.list;
  content.omissions = omissions.done();
  content.secretsRemoved = secrets.list;
  content.suspiciousInstructions = suspicious.list;
  content.counts = { secretsRemoved: secrets.total, suspiciousInstructions: suspicious.total };
  if (jsonBytes(content) > DRAFT_LIMITS.maxDraftBytes) {
    throw new DraftError(
      'draft_too_large',
      `The draft exceeds ${DRAFT_LIMITS.maxDraftBytes} bytes; draft fewer endpoints at a time`,
    );
  }
  return content;
}

/** A parameter schema the gateway can send: a scalar, or an array of scalars. */
function scalarSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const types = typeList(schema).filter((type) => type !== 'null');
  const scalar = (type: string) => ['string', 'integer', 'number', 'boolean'].includes(type);
  if (types.length === 1 && types[0] === 'array') {
    const items = isRecord(schema.items) ? schema.items : {};
    const itemTypes = typeList(items).filter(scalar);
    return { ...schema, type: 'array', items: { ...items, type: itemTypes[0] ?? 'string' } };
  }
  const kept = types.filter(scalar);
  if (kept.length === 0) return { type: 'string' };
  return { ...schema, type: kept.length === 1 ? kept[0] : kept };
}
