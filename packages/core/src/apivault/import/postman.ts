import { API_VAULT_LIMITS, type OperationInput } from '../model.js';
import {
  bounded,
  inferSchema,
  isCredentialHeader,
  isOwnedHeader,
  isSecret,
  jsonBytes,
  neutralizeTemplates,
  operationName,
  tagName,
  uniqueName,
} from './shared.js';
import { isRecord } from './structured.js';
import {
  IMPORT_LIMITS,
  ImportError,
  type ImportedAuth,
  type ImportedCollection,
  type ImportedEnvironment,
  Omissions,
} from './types.js';

/**
 * Postman Collection v2.1 (and v2.0) and Postman environment import (ADR 0035). Requests in
 * folders become operations tagged with their folder names; `:name` path segments become path
 * parameters and `{{variable}}` segments stay variable references; query keys become optional
 * parameters (their example values are not kept); headers become fixed headers unless they carry
 * a credential; a raw JSON body becomes a body schema inferred from its structure (never its
 * values). Scripts are never run or kept. Auth maps to a credential type and placement only. A
 * variable that is secret (Postman's `secret` type, a credential name, or a value that looks like
 * one) is dropped: secrets belong in the environment credential.
 */

const BASE_URL_VARIABLE = /^\{\{\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*\}\}/;
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

interface Context {
  omissions: Omissions;
  operations: OperationInput[];
  taken: Set<string>;
  /** Collection variables usable as environment variables, after secret ones were dropped. */
  variables: Map<string, string>;
  /** The collection's base URL, from its first request (or a `{{baseUrl}}`-style variable). */
  baseUrl?: string;
  baseVariable?: string;
  auth: ImportedAuth | null;
  authSeen: boolean;
  requests: number;
}

function text(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (isRecord(value) && typeof value.content === 'string') return value.content;
  return undefined;
}

/** Map a Postman auth block to a credential type and placement; values are never read. */
function mapAuth(raw: unknown, at: string, ctx: Context): void {
  if (!isRecord(raw) || typeof raw.type !== 'string' || raw.type === 'noauth' || raw.type === 'inherit') return;
  let mapped: ImportedAuth | null = null;
  if (raw.type === 'bearer') mapped = { type: 'bearer' };
  else if (raw.type === 'basic') mapped = { type: 'basic' };
  else if (raw.type === 'apikey') {
    const entries = Array.isArray(raw.apikey) ? raw.apikey.filter(isRecord) : [];
    const field = (key: string) => entries.find((entry) => entry.key === key)?.value;
    const name = field('key');
    const place = field('in') === 'query' ? 'query' : 'header';
    if (typeof name === 'string' && name !== '') mapped = { type: 'api_key', in: place, name };
  }
  if (!mapped) {
    ctx.omissions.add('unsupported_auth', at, `${at} uses "${raw.type}" auth, which the gateway cannot send`);
    return;
  }
  ctx.omissions.add('secret_dropped', at, `${at} auth values are never imported; supply the environment credential`);
  if (ctx.auth && JSON.stringify(ctx.auth) !== JSON.stringify(mapped)) {
    ctx.omissions.add('additional_auth_ignored', at, `${at} declares another credential; only the first is mapped`);
    return;
  }
  ctx.auth = mapped;
}

function scripts(raw: Record<string, unknown>, at: string, ctx: Context): void {
  if (Array.isArray(raw.event) && raw.event.length > 0) {
    ctx.omissions.add('script_ignored', at, `${at} has scripts; they are never run or imported`);
  }
}

interface ParsedUrl {
  origin?: string;
  /** Path segments after the base URL, Postman syntax. */
  segments: string[];
  query: { key: string; disabled: boolean }[];
  variables: Map<string, string | undefined>;
}

/** Split a Postman URL (string or object) into origin, path segments and query keys. */
function parseUrl(raw: unknown, ctx: Context): ParsedUrl | null {
  const variables = new Map<string, string | undefined>();
  let rawText: string | undefined;
  let query: { key: string; disabled: boolean }[] = [];
  if (typeof raw === 'string') rawText = raw;
  else if (isRecord(raw)) {
    rawText = typeof raw.raw === 'string' ? raw.raw : undefined;
    if (Array.isArray(raw.query)) {
      query = raw.query
        .filter(isRecord)
        .filter((entry) => typeof entry.key === 'string')
        .map((entry) => ({ key: entry.key as string, disabled: entry.disabled === true }));
    }
    if (Array.isArray(raw.variable)) {
      for (const entry of raw.variable.filter(isRecord)) {
        if (typeof entry.key === 'string') variables.set(entry.key, text(entry.description));
      }
    }
    if (rawText === undefined && Array.isArray(raw.host)) {
      const path = Array.isArray(raw.path)
        ? raw.path.map((segment) => (typeof segment === 'string' ? segment : ''))
        : [];
      rawText = `${raw.protocol ? `${raw.protocol}://` : ''}${raw.host.join('.')}/${path.join('/')}`;
    }
  }
  if (rawText === undefined) return null;
  let rest = rawText.trim().replace(/#.*$/, '');
  const queryStart = rest.indexOf('?');
  if (queryStart >= 0) {
    if (query.length === 0) {
      query = rest
        .slice(queryStart + 1)
        .split('&')
        .filter((pair) => pair !== '')
        .map((pair) => ({ key: decodeURIComponentSafe(pair.split('=')[0] ?? ''), disabled: false }));
    }
    rest = rest.slice(0, queryStart);
  }
  let origin: string | undefined;
  const variable = BASE_URL_VARIABLE.exec(rest);
  if (variable) {
    const name = variable[1] as string;
    ctx.baseVariable ??= name;
    if (name !== ctx.baseVariable) return { origin: `{{${name}}}`, segments: [], query, variables };
    rest = rest.slice(variable[0].length);
  } else {
    const match = /^(https?:\/\/[^/]+)(.*)$/i.exec(rest) ?? /^([^/]+\.[^/]+)(\/.*)?$/.exec(rest);
    if (!match) return null;
    origin = /^https?:/i.test(match[1] as string) ? (match[1] as string) : `https://${match[1]}`;
    rest = match[2] ?? '';
  }
  const segments = rest.split('/').filter((segment) => segment !== '');
  return { ...(origin !== undefined ? { origin } : {}), segments, query, variables };
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function request(item: Record<string, unknown>, at: string, tags: string[], ctx: Context): void {
  if (++ctx.requests > IMPORT_LIMITS.maxRequests) {
    throw new ImportError('import_too_large', `The collection holds more than ${IMPORT_LIMITS.maxRequests} requests`);
  }
  const req = typeof item.request === 'string' ? { url: item.request, method: 'GET' } : item.request;
  if (!isRecord(req)) return;
  const method = typeof req.method === 'string' ? req.method.toUpperCase() : 'GET';
  if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    ctx.omissions.add('unsupported_method', at, `${at} uses ${method}, which the gateway never sends`);
    return;
  }
  const url = parseUrl(req.url, ctx);
  if (!url) {
    ctx.omissions.add('invalid_operation', at, `${at} has no usable URL`);
    return;
  }
  if (url.origin?.startsWith('{{')) {
    ctx.omissions.add('different_origin', at, `${at} starts with another base URL variable than the collection's`);
    return;
  }
  if (url.origin !== undefined) {
    // Requests written with a literal origin share the first one; a base path is kept per request.
    ctx.baseUrl ??= url.origin;
    if (url.origin.toLowerCase() !== ctx.baseUrl.toLowerCase()) {
      ctx.omissions.add('different_origin', at, `${at} goes to another origin than the collection's first request`);
      return;
    }
  }
  scripts(item, at, ctx);
  if (req.auth !== undefined) mapAuth(req.auth, `${at}/auth`, ctx);

  const parameters: NonNullable<OperationInput['parameters']> = [];
  const segments = url.segments.map((segment) => {
    if (segment.startsWith(':') && segment.length > 1) {
      const name = segment.slice(1);
      parameters.push({
        name,
        in: 'path',
        ...(url.variables.get(name) ? { description: (url.variables.get(name) as string).slice(0, 1000) } : {}),
        schema: { type: 'string' },
      });
      return `{${name}}`;
    }
    const reference = /^\{\{\s*([^{}]+?)\s*\}\}$/.exec(segment);
    if (reference) {
      if ((reference[1] as string).startsWith('$'))
        ctx.omissions.add('dynamic_variable', at, `${at} has a dynamic variable in its path`);
      return `{{${reference[1]}}}`;
    }
    return segment;
  });
  const path = `/${segments.join('/')}`;
  for (const entry of url.query) {
    if (entry.key === '' || parameters.some((parameter) => parameter.name === entry.key)) continue;
    if (isSecret(entry.key)) {
      ctx.omissions.add(
        'credential_parameter',
        at,
        `${at} query "${entry.key}" carries the credential and was dropped`,
      );
      continue;
    }
    parameters.push({ name: entry.key, in: 'query', schema: { type: 'string' } });
  }

  const headers: Record<string, string> = {};
  let jsonContent = false;
  for (const header of Array.isArray(req.header) ? req.header.filter(isRecord) : []) {
    if (typeof header.key !== 'string' || header.disabled === true) continue;
    const name = header.key;
    const value = typeof header.value === 'string' ? header.value : '';
    if (name.toLowerCase() === 'content-type') {
      jsonContent = /json/i.test(value);
      continue;
    }
    if (isCredentialHeader(name) || isSecret(name, value)) {
      ctx.omissions.add('secret_dropped', at, `${at} header "${name}" carries a credential and was dropped`);
      continue;
    }
    if (isOwnedHeader(name)) {
      ctx.omissions.add('reserved_header', at, `${at} header "${name}" is set by the gateway`);
      continue;
    }
    if (/\{\{\s*\$/.test(value)) {
      ctx.omissions.add('dynamic_variable', at, `${at} header "${name}" uses a dynamic variable and was dropped`);
      continue;
    }
    headers[name] = value.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, '{{$1}}');
  }

  let body: OperationInput['body'];
  if (isRecord(req.body) && typeof req.body.mode === 'string' && req.body.disabled !== true) {
    const mode = req.body.mode;
    const language =
      isRecord(req.body.options) && isRecord(req.body.options.raw) ? req.body.options.raw.language : undefined;
    let sample: unknown;
    let parsed = false;
    if (
      mode === 'raw' &&
      typeof req.body.raw === 'string' &&
      (language === 'json' || jsonContent || /^\s*[[{]/.test(req.body.raw))
    ) {
      try {
        sample = JSON.parse(neutralizeTemplates(req.body.raw));
        parsed = true;
      } catch {
        parsed = false;
      }
    }
    if (method === 'GET' || method === 'HEAD') {
      ctx.omissions.add('non_json_body', at, `${at} has a body, which is not sent on ${method}`);
    } else if (!parsed) {
      ctx.omissions.add('non_json_body', at, `${at} has a ${mode} body; only JSON bodies are sent, so it was dropped`);
    } else {
      let schema = inferSchema(sample);
      if (jsonBytes(schema) > API_VAULT_LIMITS.maxSchemaBytes) {
        ctx.omissions.add('schema_truncated', at, `${at} body schema is too large; the body accepts any object`);
        schema = { type: 'object' };
      }
      body = { schema };
    }
  }

  const name = uniqueName(operationName(typeof item.name === 'string' ? item.name : `${method}_${path}`), ctx.taken);
  const description = bounded(
    text(req.description) ?? text(item.description),
    4000,
    ctx.omissions,
    `${at}/description`,
  );
  const title = bounded(item.name, 200, ctx.omissions, `${at}/name`);
  ctx.operations.push({
    name,
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
    tags,
    method: method as OperationInput['method'],
    path,
    parameters,
    ...(body ? { body } : {}),
    risk: method === 'GET' || method === 'HEAD' ? 'read' : method === 'DELETE' ? 'destructive' : 'write',
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
  });
}

function walk(items: unknown, at: string, tags: string[], depth: number, ctx: Context): void {
  if (!Array.isArray(items)) return;
  if (depth > IMPORT_LIMITS.maxFolderDepth) {
    throw new ImportError('import_too_complex', `Folders nest deeper than ${IMPORT_LIMITS.maxFolderDepth} levels`);
  }
  items.forEach((item, index) => {
    if (!isRecord(item)) return;
    const where = `${at}/${index}`;
    if (Array.isArray(item.item)) {
      scripts(item, where, ctx);
      if (item.auth !== undefined) mapAuth(item.auth, `${where}/auth`, ctx);
      const tag = typeof item.name === 'string' ? tagName(item.name) : null;
      walk(item.item, `${where}/item`, tag && tags.length < 16 ? [...tags, tag] : tags, depth + 1, ctx);
    } else request(item, where, tags, ctx);
  });
}

/** Variables of a collection or environment, without secret, disabled or unstorable ones. */
function variables(raw: unknown, at: string, omissions: Omissions, valueKey: 'value' | 'currentValue' = 'value') {
  const out = new Map<string, string>();
  if (!Array.isArray(raw)) return out;
  raw.forEach((entry, index) => {
    if (!isRecord(entry) || typeof entry.key !== 'string' || entry.enabled === false || entry.disabled === true) return;
    const where = `${at}/${index}`;
    const value = entry[valueKey] ?? entry.value;
    const text =
      typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : '';
    if (entry.type === 'secret' || isSecret(entry.key, text)) {
      omissions.add(
        'secret_dropped',
        where,
        `variable "${entry.key}" is secret and was dropped; supply it as the environment credential`,
      );
      return;
    }
    out.set(entry.key, text);
  });
  return out;
}

/** Split variables into the base URL (when `baseKey` names one) and storable variables. */
function environmentOf(
  name: string,
  all: Map<string, string>,
  baseKey: string | undefined,
  literalBase: string | undefined,
  omissions: Omissions,
  at: string,
): ImportedEnvironment {
  const out: Record<string, string> = {};
  let baseUrl = literalBase;
  for (const [key, value] of all) {
    if (
      key === baseKey ||
      (baseKey === undefined && /^(base_?url|api_?url|host)$/i.test(key) && /^https?:\/\//i.test(value))
    ) {
      if (/^https?:\/\//i.test(value)) baseUrl = value.replace(/\/+$/, '');
      continue;
    }
    if (!VARIABLE.test(key)) {
      omissions.add('invalid_variable', at, `variable "${key}" is not a usable name and was dropped`);
      continue;
    }
    out[key] = value;
  }
  return { name, ...(baseUrl !== undefined ? { baseUrl } : {}), variables: out };
}

/** Import a Postman Collection v2.x (parsed and bounds-checked). */
export function importPostman(doc: unknown): ImportedCollection {
  if (!isRecord(doc) || !Array.isArray(doc.item)) {
    throw new ImportError('invalid_import', 'The document is not a Postman collection (no `item` list)');
  }
  const info = isRecord(doc.info) ? doc.info : {};
  const schema = typeof info.schema === 'string' ? info.schema : '';
  if (schema !== '' && !/collection\/v2\.[01]\./.test(schema)) {
    throw new ImportError('invalid_import', 'Only Postman Collection v2.0 and v2.1 are supported');
  }
  const omissions = new Omissions();
  const ctx: Context = {
    omissions,
    operations: [],
    taken: new Set(),
    variables: variables(doc.variable, '#/variable', omissions),
    auth: null,
    authSeen: false,
    requests: 0,
  };
  scripts(doc, '#', ctx);
  if (doc.auth !== undefined) mapAuth(doc.auth, '#/auth', ctx);
  walk(doc.item, '#/item', [], 0, ctx);
  if (ctx.operations.length > API_VAULT_LIMITS.maxOperationsPerConnection) {
    throw new ImportError(
      'import_too_large',
      `The collection holds more than ${API_VAULT_LIMITS.maxOperationsPerConnection} requests`,
    );
  }
  const environment = environmentOf('default', ctx.variables, ctx.baseVariable, ctx.baseUrl, omissions, '#/variable');
  if (environment.baseUrl === undefined) {
    omissions.add(
      'environment_needs_base_url',
      '#/variable',
      `the collection names no base URL${ctx.baseVariable ? ` (variable "${ctx.baseVariable}" has no value)` : ''}; give environment.baseUrl`,
    );
  }
  return {
    format: 'postman',
    ...(typeof info.name === 'string' ? { title: info.name.slice(0, 200) } : {}),
    operations: ctx.operations,
    environments: [environment],
    auth: ctx.auth,
    omissions: omissions.done(),
  };
}

/** Import a Postman environment export (`{name, values: [{key, value, type, enabled}]}`). */
export function importPostmanEnvironment(doc: unknown, name?: string): ImportedCollection {
  if (!isRecord(doc) || !Array.isArray(doc.values)) {
    throw new ImportError('invalid_import', 'The document is not a Postman environment (no `values` list)');
  }
  const omissions = new Omissions();
  const all = variables(doc.values, '#/values', omissions);
  const derived =
    name ??
    (typeof doc.name === 'string'
      ? doc.name
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, '-')
          .replace(/^[^a-z]+/, '')
          .slice(0, 32)
          .replace(/[-_]+$/, '')
      : '');
  const environment = environmentOf(derived || 'default', all, undefined, undefined, omissions, '#/values');
  return {
    format: 'postman_environment',
    operations: [],
    environments: [environment],
    auth: null,
    omissions: omissions.done(),
  };
}
